import { describe, expect, it } from 'vitest'
import { LyingTalk, type Lie } from './ownClockTalk.fixture'

// The lying server of the plan for the media group: it cannot make an honest
// member send for longer than rule 8 of doc/talk-lead.md allows.

const SECOND = 1000
const MINUTE = 60 * SECOND

function seeded(seed: number) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** Members come in one after another. Ben closes his page after ten minutes. */
function benLeaves(lie: Lie, size: number) {
  const talk = new LyingTalk(lie, 'ben', seeded(size))
  const stay = ['anna', ...Array.from({ length: size - 2 }, (_, i) => `member ${i}`)]
  for (const id of ['anna', 'ben', ...stay.slice(1)]) talk.join(id)
  talk.run(10 * MINUTE)
  talk.leave('ben')
  const left = talk.now
  talk.run(60 * MINUTE)
  return { talk, stops: stay.map(id => ({ why: talk.people.get(id)?.stopped?.why, after: (talk.people.get(id)?.stopped?.at ?? Infinity) - left })) }
}

describe.each([3, 8])('a lying server, %i members', (size) => {
  it.each(['calls who left held', 'lists who left again every 50 s'] as const)('%s: everybody stops when 80 seconds are full', (lie) => {
    const { talk, stops } = benLeaves(lie, size)
    for (const { why, after } of stops) {
      expect(why).toBe('missing')
      expect(after).toBeGreaterThanOrEqual(79 * SECOND)
      expect(after).toBeLessThanOrEqual(83 * SECOND)
    }
    expect(talk.broken).toEqual([])
  })

  it.each([
    'keeps listing who left',
    'keeps listing who left, and has everybody let in again and again',
  ] as const)('%s, and refuses the removal: everybody stops at most 45 minutes after the last sign of life', (lie) => {
    const { talk, stops } = benLeaves(lie, size)
    for (const { why, after } of stops) {
      expect(why).toBe('silent')
      expect(after).toBeGreaterThan(10 * MINUTE)
      expect(after).toBeLessThanOrEqual(45 * MINUTE)
    }
    expect(talk.broken).toEqual([])
  })

  it('takes every commit but one member’s renewal: that member stops after 40 minutes and is out 2 minutes later', () => {
    const talk = new LyingTalk('refuses one renewal', 'ben', seeded(size))
    // Nobody but the first one leads, so the server need not refuse anything else of Ben's.
    for (const id of ['anna', 'ben', ...Array.from({ length: size - 2 }, (_, i) => `member ${i}`)]) talk.join(id)
    const ben = talk.people.get('ben')
    let out = 0
    talk.run(120 * MINUTE, () => { if (!out && ben?.state === null) out = talk.now })
    expect(ben?.stopped?.why).toBe('own-key')
    expect(ben?.stopped?.at).toBeLessThanOrEqual(40 * MINUTE + SECOND)
    expect(out).toBeGreaterThanOrEqual(42 * MINUTE)
    expect(out).toBeLessThanOrEqual(43 * MINUTE)
    for (const person of talk.open()) if (person !== ben) expect(person.stopped).toBeNull()
    expect(talk.broken).toEqual([])
  })
})

/** Members come, go, reload and lose their connection. */
function lives(talk: LyingTalk, random: () => number, minutes: number) {
  for (const id of ['1', '2', '3', '4', '5']) talk.join(id)
  let next = 6
  talk.run(minutes * MINUTE, () => {
    const pick = talk.open()[Math.floor(random() * talk.open().length)]
    const what = random() * 60
    if (what < 0.25 && talk.open().length < 10) talk.join(`${next++}`)
    else if (what < 0.5 && pick && talk.open().length > 3) talk.leave(pick.id)
    else if (what < 1 && pick) talk.drop(pick.id, 1000 + random() * 24_000)
  })
}

describe('random lives', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i + 1))('a server that lies, withholds, delays and repeats at random breaks no rule (%i)', (seed) => {
    const talk = new LyingTalk('anything', '', seeded(seed))
    lives(talk, seeded(1000 + seed), 150)
    expect(talk.broken).toEqual([])
    const people = [...talk.people.values()]
    // Otherwise nothing was tried.
    expect(people.reduce((sum, person) => sum + person.sendingMs, 0)).toBeGreaterThan(30 * MINUTE)
    expect(people.some(person => person.stopped !== null)).toBe(true)
  })

  it.each(Array.from({ length: 6 }, (_, i) => i + 1))('an honest server never brings an honest member’s own clock to stop it (%i)', (seed) => {
    const talk = new LyingTalk('none', '', seeded(seed))
    lives(talk, seeded(2000 + seed), 180)
    expect(talk.broken).toEqual([])
    const people = [...talk.people.values()]
    expect(people.filter(person => person.stopped !== null).map(person => person.stopped)).toEqual([])
    // Drops last up to 25 seconds, and the last answer is up to 5 older.
    expect(Math.max(...people.map(person => person.pausedMs))).toBeLessThanOrEqual(11 * SECOND)
  })
})
