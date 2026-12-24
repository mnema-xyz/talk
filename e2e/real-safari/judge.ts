// What a stretch of readings says: who really heard and saw whom, and for how long not.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Reading } from './gate.ts'

/** Less than this between two readings is silence (sum of level squared times seconds). */
const SOUND = 5e-5

export interface Verdict { first: number | null, gap: number, end: boolean, why: string }

function verdictOf(marks: { t: number, good: boolean }[], from: number, to: number, why: string): Verdict {
  let last = from
  let gap = 0
  let first: number | null = null
  for (const mark of marks) {
    if (!mark.good) continue
    first ??= (mark.t - from) / 1000
    gap = Math.max(gap, (mark.t - last) / 1000)
    last = mark.t
  }
  gap = Math.max(gap, (to - last) / 1000)
  return { first, gap, end: to - last < 3000, why }
}

function pairs(readings: Reading[], from: number, to: number): [Reading, Reading][] {
  const inside = readings.filter(reading => reading.t >= from - 1500 && reading.t <= to && reading.lines)
  return inside.slice(1).map((now, i): [Reading, Reading] => [inside[i] as Reading, now]).filter(([, now]) => now.t >= from)
}

/** WebKit's page start drifts by milliseconds; a new page is at least a second younger than the last reading of the old one. */
const sameLoad = (was: Reading, now: Reading) => Math.abs((was.load ?? 0) - (now.load ?? 0)) < 500

/**
 * Sound counts when its energy grew and its player went on: in WebKit the energy grows although the player is not allowed to
 * play, or was never started because the page is in the background.
 */
export function heard(readings: Reading[], speaker: string, from: number, to: number): Verdict {
  const seen = pairs(readings, from, to)
  let [energy, packets, stands] = [false, false, false]
  const marks = seen.map(([was, now]) => {
    const before = new Map((sameLoad(was, now) ? was.lines?.[speaker] ?? [] : []).map(line => [line.k, line]))
    let sound = false
    for (const line of now.lines?.[speaker] ?? []) {
      if (line.e - (before.get(line.k)?.e ?? 0) > SOUND) sound = true
      if (line.pk > (before.get(line.k)?.pk ?? 0)) packets = true
    }
    energy ||= sound
    const same = sameLoad(was, now) ? was.played?.[speaker] ?? 0 : 0
    const runs = (now.played?.[speaker] ?? 0) !== same
    stands ||= sound && !runs
    return { t: now.t, good: sound && runs }
  })
  const last = seen.at(-1)?.[1]
  const why = !seen.length ? 'no readings' : last?.still?.includes(speaker) ? 'player is paused' : stands ? 'player does not go on' : energy ? '' : packets ? 'packets, no sound' : last?.lines?.[speaker] ? 'line without packets' : 'no line'
  return verdictOf(marks, from, to, why)
}

/** A picture counts when the copy of it changed; a frame counter that runs (Firefox has none for a stream) has to agree. */
export function seen(readings: Reading[], source: string, from: number, to: number): Verdict {
  const picture = (reading: Reading) => source === 'stage' ? reading.stage?.picture : reading.tiles?.[source]
  const list = pairs(readings, from, to)
  const last = list.at(-1)?.[1]
  const now = last && picture(last)
  return verdictOf(list.map(([a, b]) => {
    const [was, is] = [picture(a), picture(b)]
    return { t: b.t, good: !!is && is.w > 0 && (is.f === 0 || is.f !== was?.f) && is.h !== was?.h }
  }), from, to, !now ? 'no picture' : now.w === 0 ? 'black' : now.v < 3 ? 'one colour' : '')
}

export const tell = (verdict: Verdict) => verdict.first === null
  ? `NEVER${verdict.why ? ` (${verdict.why})` : ''}`
  : `from ${verdict.first.toFixed(1)} s, longest gap ${verdict.gap.toFixed(1)} s${verdict.end ? '' : `, NOT at the end${verdict.why ? ` (${verdict.why})` : ''}`}`

// node e2e/real-safari/judge.ts <out>: judges the readings of a finished call again.
if (process.argv[1] === import.meta.filename) {
  const out = process.argv[2] ?? 'out'
  const readings = new Map<string, Reading[]>()
  const of = (who: string) => {
    const known = readings.get(who) ?? readFileSync(join(out, `${who}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Reading)
    readings.set(who, known)
    return known
  }
  for (const row of JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) as { step: string, broke?: string, listener: string, kind: string, name: string, source: string, from: number, to: number }[]) {
    if (row.broke) console.log(`! ${row.step}: ${row.broke}`)
    else console.log(`${row.step}: ${row.listener} ${row.kind} ${row.name}: ${tell((row.kind === 'sees' ? seen : heard)(of(row.listener), row.source, row.from, row.to))}`)
  }
}
