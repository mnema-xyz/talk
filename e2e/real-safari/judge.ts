// What a stretch of readings says: who really heard and saw whom, and for how long not.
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

/** Sound counts when its energy grew and its player runs: energy alone grows in a player that is not allowed to play, too. */
export function heard(readings: Reading[], speaker: string, from: number, to: number): Verdict {
  const seen = pairs(readings, from, to)
  let [energy, packets] = [false, false]
  const marks = seen.map(([was, now]) => {
    const before = new Map((was.load === now.load ? was.lines?.[speaker] ?? [] : []).map(line => [line.k, line]))
    let sound = false
    for (const line of now.lines?.[speaker] ?? []) {
      if (line.e - (before.get(line.k)?.e ?? 0) > SOUND) sound = true
      if (line.pk > (before.get(line.k)?.pk ?? 0)) packets = true
    }
    energy ||= sound
    return { t: now.t, good: sound && !now.still?.includes(speaker) }
  })
  const last = seen.at(-1)?.[1]
  const why = !seen.length ? 'no readings' : last?.still?.includes(speaker) ? 'player stands still' : energy ? '' : packets ? 'packets, no sound' : last?.lines?.[speaker] ? 'line without packets' : 'no line'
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
