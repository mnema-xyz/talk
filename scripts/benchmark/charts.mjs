#!/usr/bin/env node
// Draws the charts of a benchmark series from its summary (see summarize.mjs). No dependencies.
//
//   node scripts/benchmark/charts.mjs doc/benchmark/data/2026-12/summary.json doc/images/benchmark/2026-12
//
// Every chart is one self-contained SVG: its own surface, light and dark colours through
// light-dark() (an <img> follows the reader's system setting, inline SVG follows the page),
// a title and description for screen readers, and every figure that is drawn is also printed
// as a number in the chart or in the tables of doc/benchmark.md. Marks: the bar is the median of
// the runs, the dots are the single runs, the whisker is the range (minimum to maximum), the
// hollow diamond is the figure of an earlier record, where there is one.
//
// Colours (checked with the data-visualisation palette validator, light and dark): one forest
// green for the series of this series of runs, one blue for a second series (generator on
// another machine), a three-step green ramp for percentiles, grey for earlier records.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [summaryFile, outDir] = process.argv.slice(2);
if (!summaryFile || !outDir) {
  console.error('usage: charts.mjs SUMMARY_JSON OUT_DIR');
  process.exit(2);
}
const S = JSON.parse(readFileSync(summaryFile, 'utf8'));
const META = S.meta ?? {};
mkdirSync(outDir, { recursive: true });

const W = 760;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (v, d = 2) => (v === null || v === undefined ? 'n/a' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d }));

const STYLE = `
  svg { color-scheme: light dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .bg { fill: light-dark(#ffffff, #171918); }
  .t1 { fill: light-dark(#0f1a15, #e6eae8); }
  .t2 { fill: light-dark(#45564d, #a3b3aa); }
  .grid { stroke: light-dark(#dde5e1, #2b2f2d); stroke-width: 1; }
  .axis { stroke: light-dark(#aebcb5, #3b413e); stroke-width: 1; }
  .s0 { fill: light-dark(#1c7a50, #2da771); }
  .s1 { fill: light-dark(#257de0, #338ced); }
  .r0 { fill: light-dark(#7cc4a0, #2a7d58); }
  .r1 { fill: light-dark(#2e9a68, #3fae7d); }
  .r2 { fill: light-dark(#14573b, #8ad9b4); }
  .l0 { stroke: light-dark(#1c7a50, #2da771); }
  .l1 { stroke: light-dark(#257de0, #338ced); }
  .whisk { stroke: light-dark(#0f1a15, #e6eae8); stroke-width: 1.5; fill: none; }
  .dot { fill: light-dark(#0f1a15, #e6eae8); stroke: light-dark(#ffffff, #171918); stroke-width: 1.5; }
  .ref { fill: light-dark(#ffffff, #171918); stroke: light-dark(#56675e, #a3b3aa); stroke-width: 2; }
  .refline { stroke: light-dark(#56675e, #a3b3aa); stroke-width: 1.5; stroke-dasharray: 5 4; }
  .gap { stroke: light-dark(#ffffff, #171918); stroke-width: 2; }
  .h1 { font-size: 18px; font-weight: 650; }
  .h2 { font-size: 12px; }
  .lab { font-size: 12px; }
  .val { font-size: 12px; font-weight: 600; }
  .tick { font-size: 11px; }
  .pt { font-size: 13px; font-weight: 600; }
`;

/** A "nice" axis maximum and tick step for a value range starting at zero. */
function niceScale(max, ticks = 4) {
  const raw = max / ticks || 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  return { max: step * Math.ceil(max / step - 1e-9), step };
}

class Svg {
  constructor(height, title, desc) {
    this.h = height;
    this.title = title;
    this.desc = desc;
    this.parts = [];
  }
  add(s) {
    this.parts.push(s);
    return this;
  }
  text(x, y, s, cls, anchor = 'start', extra = '') {
    return this.add(`<text x="${x}" y="${y}" class="${cls}" text-anchor="${anchor}"${extra}>${esc(s)}</text>`);
  }
  render() {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${this.h}" width="${W}" height="${this.h}" role="img" aria-labelledby="t d">
<title id="t">${esc(this.title)}</title>
<desc id="d">${esc(this.desc)}</desc>
<style>${STYLE}</style>
<rect class="bg" width="${W}" height="${this.h}" rx="12"/>
${this.parts.join('\n')}
</svg>
`;
  }
}

function wrap(line, width = 112) {
  const out = [];
  let cur = '';
  for (const w of line.split(' ')) {
    if ((cur + ' ' + w).trim().length > width) {
      out.push(cur);
      cur = w;
    } else cur = (cur + ' ' + w).trim();
  }
  if (cur) out.push(cur);
  return out;
}

function header(svg, title, lines) {
  svg.text(24, 34, title, 'h1 t1');
  const all = lines.flatMap((l) => wrap(l));
  all.forEach((l, i) => svg.text(24, 54 + i * 16, l, 'h2 t2'));
  return 54 + all.length * 16;
}

/**
 * A grouped bar panel. groups: [{label, bars: [{cls, value, min, max, runs, ref, text}]}].
 * box: {x, y, w, h} is the plot area (labels go around it). unit is printed on the panel title.
 */
function panel(svg, { x, y, w, h, title, unit, groups, fmt = (v) => num(v), labelFmt = fmt, yMax }) {
  const all = groups.flatMap((g) => g.bars.flatMap((b) => [b.value, b.max, b.ref ?? 0]).filter((v) => typeof v === 'number'));
  const sc = niceScale(yMax ?? Math.max(...all, 1e-9) * 1.12);
  const Y = (v) => y + h - (v / sc.max) * h;
  svg.text(x, y - 18, title, 'pt t1');
  if (unit) svg.text(x + w, y - 18, unit, 'tick t2', 'end');
  for (let t = 0; t <= sc.max + 1e-9; t += sc.step) {
    svg.add(`<line x1="${x}" x2="${x + w}" y1="${Y(t)}" y2="${Y(t)}" class="${t === 0 ? 'axis' : 'grid'}"/>`);
    svg.text(x - 8, Y(t) + 4, fmt(t), 'tick t2', 'end');
  }
  const gw = w / groups.length;
  groups.forEach((g, gi) => {
    const n = g.bars.length;
    const bw = Math.min(46, (gw * 0.7) / n);
    const x0 = x + gi * gw + (gw - bw * n - 2 * (n - 1)) / 2;
    g.bars.forEach((b, bi) => {
      const bx = x0 + bi * (bw + 2);
      const top = Y(b.value);
      const hh = Math.max(y + h - top, 0);
      if (hh > 0) {
        const r = Math.min(4, bw / 2, hh);
        svg.add(`<path class="${b.cls}" d="M${bx} ${y + h} V${top + r} Q${bx} ${top} ${bx + r} ${top} H${bx + bw - r} Q${bx + bw} ${top} ${bx + bw} ${top + r} V${y + h} Z"/>`);
      }
      const cx = bx + bw / 2;
      if (typeof b.min === 'number' && typeof b.max === 'number' && b.max > b.min) {
        svg.add(`<path class="whisk" d="M${cx - 5} ${Y(b.max)} H${cx + 5} M${cx} ${Y(b.max)} V${Y(b.min)} M${cx - 5} ${Y(b.min)} H${cx + 5}"/>`);
      }
      (b.runs ?? []).forEach((r, ri) => {
        const dx = (ri - ((b.runs.length - 1) / 2)) * 7;
        svg.add(`<circle class="dot" cx="${cx + dx}" cy="${Y(r)}" r="3"/>`);
      });
      if (typeof b.ref === 'number') {
        const ry = Y(b.ref);
        svg.add(`<path class="ref" d="M${cx} ${ry - 6.5} L${cx + 6.5} ${ry} L${cx} ${ry + 6.5} L${cx - 6.5} ${ry} Z"/>`);
      }
      svg.text(cx, Math.min(Y(Math.max(b.max ?? b.value, b.value)) - 10, top - 10), b.text ?? labelFmt(b.value), 'val t1', 'middle');
    });
    svg.text(x + gi * gw + gw / 2, y + h + 20, g.label, 'lab t1', 'middle');
    if (g.sub) svg.text(x + gi * gw + gw / 2, y + h + 35, g.sub, 'tick t2', 'middle');
  });
}

/** Legend row of coloured squares, plus the keys for dots, whisker and diamond. */
function legend(svg, y, items, { runsKey = true, refLabel = null } = {}) {
  let x = 24;
  for (const it of items) {
    svg.add(`<rect class="${it.cls}" x="${x}" y="${y - 10}" width="12" height="12" rx="3"/>`);
    svg.text(x + 18, y, it.label, 'lab t2');
    x += 18 + it.label.length * 6.6 + 18;
  }
  if (runsKey) {
    svg.add(`<circle class="dot" cx="${x + 6}" cy="${y - 4}" r="3"/>`);
    svg.text(x + 16, y, 'one run', 'lab t2');
    x += 16 + 7 * 6.6 + 14;
    svg.add(`<path class="whisk" d="M${x} ${y - 10} V${y + 2} M${x - 4} ${y - 10} H${x + 4} M${x - 4} ${y + 2} H${x + 4}"/>`);
    svg.text(x + 10, y, 'range', 'lab t2');
    x += 10 + 5 * 6.6 + 14;
  }
  if (refLabel) {
    svg.add(`<path class="ref" d="M${x + 6} ${y - 11} L${x + 12} ${y - 4} L${x + 6} ${y + 3} L${x} ${y - 4} Z"/>`);
    svg.text(x + 20, y, refLabel, 'lab t2');
  }
}

const bar = (cls, st, extra = {}) => ({ cls, value: st?.median ?? 0, min: st?.min, max: st?.max, runs: st?.values, ...extra });
const have = (...v) => v.every((x) => x !== null && x !== undefined);
const write = (name, svg) => {
  writeFileSync(join(outDir, name), svg.render());
  console.log('wrote', join(outDir, name));
};
const REF = META.references ?? {};
const ver = META.version ?? '3.3.20';
const cond = META.conditions ?? 'Intel N100, 4 cores, 16 GB; generator on the same machine';

// ---------------------------------------------------------------- 1. chat: CPU and memory
{
  const names = ['chat100', 'chat300', 'chat1000'].filter((n) => S.scenarios[n]);
  if (names.length) {
    const svg = new Svg(372, `Chat on server ${ver}: CPU and memory by number of sessions`, `Server CPU in cores and peak resident memory in megabytes for 100, 300 and 1,000 chat sessions, median of ${S.scenarios[names[0]].runs} runs with the single runs and the range. ${cond}.`);
    const sub = header(svg, `Chat, server ${ver}: CPU and memory`, [`Median of ${S.scenarios[names[0]].runs} runs per size (dots: single runs, whisker: range). ${cond}.`, 'Diamond: server 3.3.0 record (one run).']);
    const groups = (key, refKey) => names.map((n) => ({ label: `${num(S.scenarios[n].sessions.median, 0)} sessions`, bars: [bar('s0', S.scenarios[n][key], { ref: REF['3.3.0']?.[n]?.[refKey] })] }));
    panel(svg, { x: 64, y: sub + 52, w: 300, h: 170, title: 'Server CPU', unit: 'cores (4.0 = whole host)', groups: groups('cpu', 'cpu'), fmt: (v) => num(v, 1), labelFmt: (v) => num(v, 2) });
    panel(svg, { x: 436, y: sub + 52, w: 300, h: 170, title: 'Server memory', unit: 'MB, peak resident', groups: groups('rss_mb', 'rss_mb'), fmt: (v) => num(v, 0) });
    svg.h = sub + 52 + 170 + 44;
    write('chat-resources.svg', svg);

    const svg2 = new Svg(372, `Chat on server ${ver}: delivery latency by number of sessions`, `Time from sending a message to every session reading it, 50th, 95th and 99th percentile, median of ${S.scenarios[names[0]].runs} runs, for 100, 300 and 1,000 sessions. Nothing was lost in any run.`);
    const sub2 = header(svg2, `Chat, server ${ver}: delivery latency`, [`Send request to every session reading the message; median of ${S.scenarios[names[0]].runs} runs per size, dots are single runs. ${cond}.`]);
    const lat = names.map((n) => ({
      label: `${num(S.scenarios[n].sessions.median, 0)} sessions`,
      bars: [bar('r0', S.scenarios[n].p50, { ref: REF['3.3.0']?.[n]?.p50 }), bar('r1', S.scenarios[n].p95, { ref: REF['3.3.0']?.[n]?.p95 }), bar('r2', S.scenarios[n].p99, { ref: REF['3.3.0']?.[n]?.p99 })],
    }));
    panel(svg2, { x: 64, y: sub2 + 50, w: 672, h: 190, title: 'Delivery latency', unit: 'milliseconds', groups: lat, fmt: (v) => num(v, 0) });
    svg2.h = sub2 + 50 + 190 + 74;
    legend(svg2, sub2 + 50 + 190 + 48, [{ cls: 'r0', label: 'p50' }, { cls: 'r1', label: 'p95' }, { cls: 'r2', label: 'p99' }], { refLabel: REF['3.3.0'] ? 'server 3.3.0 record' : null });
    write('chat-latency.svg', svg2);
  }
}

// ---------------------------------------------------------------- 2. voice: CPU and memory
{
  const names = ['voice', 'relay', 'mixed'].filter((n) => S.scenarios[n]);
  if (names.length) {
    const label = { voice: ['Direct', 'screen to 99'], relay: ['Relay', 'screen, 3 speakers'], mixed: ['Mixed', 'screen, 10 cams'] };
    const svg = new Svg(400, `Voice and screen share on server ${ver}: CPU and memory`, `Server CPU in cores and peak resident memory for one screen share to 99 members directly, a screen and three speakers through the built-in relay, and the mixed Talk of a screen, ten cameras and three speakers with 100 members. Median of ${S.scenarios[names[0]].runs} runs.`);
    const sub = header(svg, `Voice and screen share, server ${ver}: CPU and memory`, [`Median of ${S.scenarios[names[0]].runs} runs per shape (dots: single runs, whisker: range). ${cond}.`, 'Direct: one screen to 99 members. Relay: screen and 3 speakers, all media through the built-in relay. Mixed: screen, 10 cameras and 3 speakers, 100 members. Synthetic media: 1.5 Mbit/s screen, 300 kbit/s cameras. Diamond: earlier record (3.3.0; mixed CPU: 3.3.9).']);
    const groups = (key, refKey) => names.map((n) => ({ label: label[n][0], sub: label[n][1], bars: [bar('s0', S.scenarios[n][key], { ref: REF[n === 'mixed' && key === 'cpu' ? '3.3.9' : '3.3.0']?.[n]?.[refKey] })] }));
    panel(svg, { x: 64, y: sub + 52, w: 300, h: 190, title: 'Server CPU', unit: 'cores (4.0 = whole host)', groups: groups('cpu', 'cpu'), fmt: (v) => num(v, 1), labelFmt: (v) => num(v, 2) });
    panel(svg, { x: 436, y: sub + 52, w: 300, h: 190, title: 'Server memory', unit: 'MB, peak resident', groups: groups('rss_mb', 'rss_mb'), fmt: (v) => num(v, 0) });
    svg.h = sub + 52 + 190 + 62;
    write('voice-resources.svg', svg);
  }
}

// ---------------------------------------------------------------- 3. idle
if (S.idle) {
  const i = S.idle;
  const svg = new Svg(300, `Idle server ${ver}: memory and CPU with nobody connected`, `Resident memory, Go heap in use and CPU of the application process with no member connected, ${i.runs} runs of five minutes after a restart and a one minute warm-up.`);
  const sub = header(svg, `Idle, server ${ver}: nobody connected`, [`${i.runs} runs, each a fresh container start, 60 s warm-up, then ${num(i.per_run[0].seconds, 0)} s of samples every 5 s. ${cond}.`]);
  panel(svg, { x: 64, y: sub + 40, w: 330, h: 140, title: 'Memory', unit: 'MB', fmt: (v) => num(v, 0), groups: [
    { label: 'Resident (RSS)', bars: [bar('s0', i.rss_mb)] },
    { label: 'Go heap in use', bars: [bar('s0', i.heap_mb)] },
  ] });
  panel(svg, { x: 480, y: sub + 40, w: 256, h: 140, title: 'CPU', unit: 'cores', fmt: (v) => num(v, 3), groups: [{ label: 'Application process', bars: [bar('s0', i.cpu_cores, { text: num(i.cpu_cores.median, 4) })] }] });
  svg.h = sub + 40 + 140 + 48;
  write('idle.svg', svg);
}

// ---------------------------------------------------------------- 4. send cost
if (S.sendcost?.direct && S.sendcost?.runtime) {
  const sc = S.sendcost;
  const cpus = Object.keys(sc.direct).sort((a, b) => a - b);
  const svg = new Svg(380, 'Packets per second that one UDP socket carries', `Packets per second that one socket carries when 1, 2 and 4 goroutines write to it, with Go's default write path and with the server's direct path, from the repository's Go benchmark on the Intel N100, 1,200-byte packets to loopback. Derived from the median time per send of ${sc.direct[cpus[0]].n} runs.`);
  const sub = header(svg, 'Packets per second that one UDP socket carries', [`go test -bench ParallelSend (internal/fastudp), ${sc.direct[cpus[0]].n} runs of 3 s each, 1,200-byte packets to a loopback receiver; ${cond.split(';')[0]}. Packets per second = 1 / median time per send; under each group the time per send of the default path and of the direct path. Diamond: the 45,000 packets a second quoted before this measurement. Labels in thousands of packets per second.`]);
  const groups = cpus.map((c) => ({
    label: c === '1' ? '1 goroutine' : `${c} goroutines`,
    sub: `${(sc.runtime[c].median / 1000).toFixed(1)} / ${(sc.direct[c].median / 1000).toFixed(1)} µs per send`,
    bars: [
      { cls: 'r1', value: sc.runtime[c].packets_per_s_median, text: `${num(sc.runtime[c].packets_per_s_median / 1000, 0)}k`, ref: c === '4' ? 45000 : undefined },
      { cls: 's0', value: sc.direct[c].packets_per_s_median, text: `${num(sc.direct[c].packets_per_s_median / 1000, 0)}k` },
    ],
  }));
  panel(svg, { x: 84, y: sub + 54, w: 652, h: 190, title: 'Packets per second through one socket', unit: 'packets/s', groups, fmt: (v) => num(v, 0) });
  svg.h = sub + 54 + 190 + 100;
  legend(svg, sub + 54 + 190 + 74, [{ cls: 'r1', label: "Go's default write path (one send at a time)" }, { cls: 's0', label: "server's direct path (all at once)" }], { runsKey: false, refLabel: '45,000/s (earlier claim)' });
  write('send-cost.svg', svg);
}

// ---------------------------------------------------------------- 5. screen-share transit latency
{
  const names = ['voice', 'relay', 'mixed'].filter((n) => S.scenarios[n]?.transit_p50);
  if (names.length) {
    const label = { voice: ['Screen to 99', 'direct'], relay: ['Screen + 3 speakers', 'through the relay'], mixed: ['Screen, 10 cameras,', '3 speakers, 100 members'] };
    const svg = new Svg(372, `Screen share on server ${ver}: delay through the server`, `Time a video packet needs from the publisher's write through the server to a viewer's read, 50th, 95th and 99th percentile, with generator and server on the same machine. Median of ${S.scenarios[names[0]].transit_p50.n} runs. This is not glass-to-glass latency.`);
    const sub = header(svg, `Screen share, server ${ver}: packet delay through the server`, ['Video packets (the screen; in the mixed shape also the cameras), publisher write to viewer read, same host and clock, with the generator on the same four cores. Not glass to glass: capture, encoding, decoding, the browser\'s jitter buffer and the network add to it. Dots: single runs.']);
    const groups = names.map((n) => ({ label: label[n][0], sub: label[n][1], bars: [bar('r0', S.scenarios[n].transit_p50), bar('r1', S.scenarios[n].transit_p95), bar('r2', S.scenarios[n].transit_p99)] }));
    panel(svg, { x: 64, y: sub + 52, w: 672, h: 170, title: 'Delay', unit: 'milliseconds', groups, fmt: (v) => num(v, 0) });
    svg.h = sub + 52 + 170 + 100;
    legend(svg, sub + 52 + 170 + 74, [{ cls: 'r0', label: 'p50' }, { cls: 'r1', label: 'p95' }, { cls: 'r2', label: 'p99' }], { runsKey: true });
    write('screen-transit.svg', svg);
  }
}

// ---------------------------------------------------------------- 6. generator on this machine vs over the LAN
{
  const names = ['chat1000', 'voice', 'relay', 'mixed'].filter((n) => S.scenarios[n] && S.lan?.[n]);
  if (names.length) {
    const label = { chat1000: ['Chat', '1,000 sessions'], voice: ['Screen to 99', 'direct'], relay: ['Screen + 3 speakers', 'relay'], mixed: ['Mixed Talk', '100 members'] };
    const svg = new Svg(392, `Server ${ver}: load generator on the host or on another machine`, `Server CPU in cores for the same scenarios with the load generator on the same machine and with it on a laptop on the local network. Medians with the single runs.`);
    const sub = header(svg, `Server ${ver}: generator on the host and on a laptop over the LAN`, ['Same server, same scenarios. Green: generator on the same four cores (median of three runs). Blue: generator on a laptop in a Linux container, over Wi-Fi 6E, one run each; the relay shape could not be run this way. The server CPU is the application process only; dots are single runs.']);
    const groups = names.map((n) => ({ label: label[n][0], sub: label[n][1], bars: [bar('s0', S.scenarios[n].cpu), bar('s1', S.lan[n].cpu)] }));
    panel(svg, { x: 64, y: sub + 52, w: 672, h: 190, title: 'Server CPU', unit: 'cores (4.0 = whole host)', groups, fmt: (v) => num(v, 1), labelFmt: (v) => num(v, 2) });
    svg.h = sub + 52 + 190 + 100;
    legend(svg, sub + 52 + 190 + 74, [{ cls: 's0', label: 'generator on the host' }, { cls: 's1', label: 'generator on a laptop (LAN)' }], {});
    write('lan-vs-host.svg', svg);
  }
}

// ---------------------------------------------------------------- 7. setup time
if (S.setup?.phases) {
  const ph = S.setup.phases;
  const order = [['setup', 'Setup assistant'], ['pull', 'Pull images (cached)'], ['up', 'docker compose up --wait'], ['login', 'First sign-in']].filter(([k]) => ph[k]);
  const total = order.reduce((a, [k]) => a + ph[k].median, 0);
  const svg = new Svg(230, 'Time from an empty folder to the first sign-in', `Median time of ${ph[order[0][0]].n} fresh installs on the NAS: ${order.map(([k, l]) => `${l} ${num(ph[k].median / 1000, 1)} seconds`).join(', ')}; total about ${num(total / 1000, 0)} seconds. DNS, certificate and router steps are not included.`);
  header(svg, 'Fresh install to first sign-in', [`Median of ${ph[order[0][0]].n} runs on the test host, images already on the machine. DNS, certificate and router steps are not included.${S.setup.first_manual_run_ms?.pull ? ` A first run that had to download the object-store image spent ${num(S.setup.first_manual_run_ms.pull / 1000, 1)} s on the pull instead.` : ''}`]);
  const x0 = 24, wBar = W - 48, y0 = 100, hBar = 34;
  let x = x0;
  const cls = ['r0', 'r1', 'r2', 's0'];
  order.forEach(([k, l], idx) => {
    const wSeg = Math.max((ph[k].median / total) * wBar, 3);
    svg.add(`<rect class="${cls[idx % cls.length]}" x="${x}" y="${y0}" width="${wSeg}" height="${hBar}" rx="${idx === 0 ? 6 : 0}"/><line class="gap" x1="${x + wSeg}" x2="${x + wSeg}" y1="${y0}" y2="${y0 + hBar}"/>`);
    x += wSeg;
  });
  let ly = y0 + hBar + 30;
  order.forEach(([k, l], idx) => {
    svg.add(`<rect class="${cls[idx % cls.length]}" x="24" y="${ly - 11}" width="12" height="12" rx="3"/>`);
    svg.text(44, ly, `${l}: ${num(ph[k].median / 1000, 1)} s (range ${num(ph[k].min / 1000, 1)} to ${num(ph[k].max / 1000, 1)} s)`, 'lab t1');
    ly += 20;
  });
  svg.text(W - 24, y0 - 10, `total about ${num(total / 1000, 0)} s`, 'val t1', 'end');
  svg.h = ly + 6;
  write('setup-time.svg', svg);
}
