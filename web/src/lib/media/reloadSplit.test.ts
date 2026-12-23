// Members reload while others stay in the Talk (see reloadRace.test.ts), over the
// timings the page load and the microphone allow, and what the repair for it may
// and may not do. The real call on production timing, a fake clock and an honest
// relay (reloadTalk.fixture.ts).
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { ReloadTalk, type TalkOptions } from './reloadTalk.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

let talk: ReloadTalk | null = null
afterEach(async () => { await close() })

async function close() {
  await talk?.close()
  talk = null
}

async function formed(ids: string[], options: TalkOptions = {}, together = 1): Promise<ReloadTalk> {
  await close()
  talk = new ReloadTalk(ids, options)
  await talk.form(together)
  expect(talk.agreed()).toBe(true)
  return talk
}

/** Time from page load to voice_join, and the gap between the reloads. */
const JOIN_AFTER = [100, 300, 800, 1500, 3000]
const GAPS = [0, 200, 500, 1000, 2000, 4000]
const ALL_TIMINGS = JOIN_AFTER.flatMap(joinAfter => GAPS.map(gap => ({ joinAfter, gap })))
const LIMIT_MS = 90_000
/** Within this long everybody hears everybody again. */
const HEALED_S = 20

const idsOf = (members: number) => Array.from({ length: members }, (_, index) => fixtureId(index + 1))
const pick = (ids: string[], indices: readonly number[] = []) => indices.map(index => ids[index] as string)

/** The timings after which the Talk is still split 20 s later when `who` (indices, in order) reloads. */
async function splitTimings(members: number, who: readonly number[], options: TalkOptions = {}): Promise<string[]> {
  const ids = idsOf(members)
  const split: string[] = []
  for (const [index, { joinAfter, gap }] of ALL_TIMINGS.entries()) {
    const room = await formed(ids, options)
    // The maintenance tick is at another point of its 30 s in every run.
    await room.run((index * 7000) % 30_000, 250)
    pick(ids, who).forEach((id, order) => room.reload(id, order * gap, joinAfter))
    const seconds = await room.healedAfter(LIMIT_MS)
    if (seconds > HEALED_S) split.push(`join after ${joinAfter}, gap ${gap}: ${seconds} s`)
  }
  return split
}

describe('the 120 timings of a reload', () => {
  it.each([
    { name: 'the two lowest of three', members: 3, who: [0, 1] },
    { name: 'the two lowest of four', members: 4, who: [0, 1] },
    { name: 'the three lowest of four', members: 4, who: [0, 1, 2] },
    { name: 'the lowest of three alone', members: 3, who: [0] },
  ])('$name: all are together within 20 s', { timeout: 120_000 }, async ({ members, who }) => {
    expect(await splitTimings(members, who)).toEqual([])
  })

  it.each([[0, 1], [0, 1, 2]])('of five, the lowest %i to %i: all are together within 20 s', { timeout: 120_000 }, async (...who) => {
    expect(await splitTimings(5, who)).toEqual([])
  })
})

describe('members who send no frames (muted, or listen-only)', () => {
  it.each([
    { name: 'the lowest id, in a Talk of three', members: 3, silent: [0] },
    { name: 'the lowest id, in a Talk of five', members: 5, silent: [0] },
    { name: 'both who reload, in a Talk of four', members: 4, silent: [0, 1] },
    { name: 'everybody, in a Talk of four', members: 4, silent: [0, 1, 2, 3] },
  ])('are back with the others just as fast: $name', { timeout: 120_000 }, async ({ members, silent }) => {
    expect(await splitTimings(members, [0, 1], { silent: pick(idsOf(members), silent) })).toEqual([])
  })
})

describe('a member that sends frames nobody can open', () => {
  const TEN_MINUTES = 600_000

  /** Ten minutes of a Talk with it: the longest the others did not hold one key together, in seconds, and what each of them sent. */
  async function tenMinutes(members: number, hostile: number, options: TalkOptions = {}) {
    const ids = idsOf(members)
    const others = ids.filter((_, index) => index !== hostile)
    const room = await formed(ids, { garbage: pick(ids, [hostile]), ...options })
    const from = room.now
    const since = (times: readonly number[] = []) => times.filter(at => at > from)
    let apart = 0
    let stretch = 0
    for (let second = 0; second < TEN_MINUTES / 1000; second++) {
      await room.run(1000, 500)
      stretch = room.agreed(others) ? 0 : stretch + 1
      apart = Math.max(apart, stretch)
    }
    const offers = others.map(id => since(room.tabs.get(id)?.offeredAt))
    const commits = others.map(id => since(room.tabs.get(id)?.committedAt))
    const keyLosses = others.reduce((sum, id) => sum + (room.tabs.get(id)?.startOvers ?? 0), 0)
    return { apart, offers, commits, keyLosses }
  }

  const BACKOFF = [30_000, 60_000, 120_000, 240_000, 300_000]
  function expectWithinBackoff(offers: number[][]) {
    for (const at of offers) {
      expect(at.length).toBeGreaterThan(0)
      at.slice(1).forEach((time, index) => expect(time - (at[index] as number), `wait ${index + 1}`).toBeGreaterThanOrEqual((BACKOFF[index] ?? 300_000) - 1000))
    }
  }

  it.each([3, 5])('moves nobody when it is not the lowest id, in a Talk of %i', { timeout: 120_000 }, async (members) => {
    for (const hostile of [1, members - 1]) {
      const { apart, offers, commits, keyLosses } = await tenMinutes(members, hostile)
      expect(offers).toEqual(offers.map(() => []))
      // The lowest id shows its group for it, which costs the others one new epoch each time.
      expectWithinBackoff(commits.slice(0, 1))
      expect(commits.slice(1)).toEqual(commits.slice(1).map(() => []))
      expect(keyLosses).toBe(0)
      // A look may fall into the moment a commit is on its way.
      expect(apart).toBeLessThanOrEqual(1)
    }
  })

  it('as the lowest id is asked no more often than the backoff allows, and the others never lose their keys', { timeout: 120_000 }, async () => {
    const { offers, keyLosses } = await tenMinutes(4, 0)
    expectWithinBackoff(offers)
    expect(keyLosses).toBe(0)
  })

  it('and lets nobody in, as the lowest id: the others stay in their group and hear each other all the time', { timeout: 120_000 }, async () => {
    const ids = idsOf(4)
    const { offers, keyLosses, apart } = await tenMinutes(4, 0, { unanswering: pick(ids, [0]) })
    expectWithinBackoff(offers)
    expect({ apart, keyLosses }).toEqual({ apart: 0, keyLosses: 0 })
  })

  it('is told apart by the call: the others see it unreadable since it started, and no one else', { timeout: 60_000 }, async () => {
    const ids = idsOf(4)
    const room = await formed(ids, { garbage: pick(ids, [1]) })
    const since = room.tabs.get(ids[2] as string)?.call.unreadableSince?.()
    expect([...(since?.keys() ?? [])]).toEqual([ids[1]])
    expect((since?.get(ids[1] as string) ?? Infinity) <= Date.now()).toBe(true)
  })
})

describe('members who keep reloading', () => {
  /** The longest the others did not hold one key together, in seconds, while `who` reload `count` times, and for a while after. */
  async function longestApart(who: readonly number[], count: number, every: number, garbage: boolean, phase: number): Promise<number> {
    const ids = idsOf(5)
    const others = ids.filter(id => !pick(ids, who).includes(id))
    const room = await formed(ids, garbage ? { garbage: pick(ids, who) } : {})
    await room.run(phase, 250)
    for (let round = 0; round < count; round++) pick(ids, who).forEach((id, order) => room.after(500 + round * every + order * 300, () => { if (!room.tabs.get(id)?.closed) room.reload(id, 0, 300) }))
    let longest = 0
    let stretch = 0
    for (let second = 0; second < count * every / 1000 + 120; second++) {
      await room.run(1000, 250)
      stretch = room.agreed(others) ? 0 : stretch + 1
      longest = Math.max(longest, stretch)
    }
    return longest
  }

  it.each([
    { name: 'the lowest id, eight times, honestly', who: [0], garbage: false },
    { name: 'the lowest id, with frames nobody can open', who: [0], garbage: true },
    { name: 'the two lowest, with frames nobody can open', who: [0, 1], garbage: true },
    { name: 'the lowest and the highest, with frames nobody can open', who: [0, 4], garbage: true },
    { name: 'the two lowest, honestly', who: [0, 1], garbage: false },
  ])('never take the others apart: $name', { timeout: 120_000 }, async ({ who, garbage }) => {
    for (const every of [6000, 10_000, 25_000]) for (const count of [1, 2, 8]) for (const phase of [0, 14_000]) {
      // A look may fall into the moment they move together.
      expect(await longestApart(who, count, every, garbage, phase), `every ${every} ms, ${count} times, phase ${phase}`).toBeLessThanOrEqual(1)
    }
  })
})

describe('a large Talk', () => {
  const SIXTY = idsOf(60)
  const FORTY_FIVE = idsOf(45)

  /** The last of `seconds` seconds after which those `among` did not all hold the same keys; 0 when they always did. */
  async function lastApart(room: ReloadTalk, among: readonly string[], seconds: number): Promise<number> {
    let last = 0
    for (let second = 1; second <= seconds; second++) {
      await room.run(1000, 250)
      if (!room.agreed(among)) last = second
    }
    return last
  }
  const sent = (room: ReloadTalk, from: number, what: 'offeredAt' | 'committedAt') => [...room.tabs.values()].flatMap(tab => tab[what]).filter(at => at > from).length

  it.each([3, 5, 12])('of %i is whole again a few seconds after each time the two lowest reloaded together, however often they do', { timeout: 60_000 }, async (members) => {
    const ids = idsOf(members)
    const room = await formed(ids)
    for (let round = 0; round < 8; round++) {
      pick(ids, [0, 1]).forEach((id, order) => room.reload(id, order * ((round * 137) % 400), 500))
      expect(await room.healedAfter(60_000), `round ${round}`).toBeLessThanOrEqual(12)
      await room.run(10_000, 250)
    }
  })

  it('whose members came in one after another stays together while the two lowest reload again and again: they all follow, or none does', { timeout: 60_000 }, async () => {
    const ids = idsOf(12)
    const room = await formed(ids, {}, 5)
    for (let round = 0; round < 5; round++) pick(ids, [0, 1]).forEach((id, order) => room.reload(id, round * 12_000 + order * 300, 300))
    expect(await lastApart(room, ids.slice(2), 90)).toBe(0)
  })

  it.each([
    [5, 0], [20, 0], [20, 4],
  ])('and so it does when the lowest one was away for %i s before, and %i of them came in meanwhile', { timeout: 60_000 }, async (away, newcomers) => {
    const ids = idsOf(12)
    // They came in one by one, so each looks after its group at a moment of its own, some of them while the lowest one is away.
    const room = await formed(ids)
    const together = (at: number) => pick(ids, [0, 1]).forEach((id, order) => room.reload(id, at + order * 300, 300))
    together(500)
    for (const id of ids.slice(12 - newcomers)) room.leave(id, 25_000, 15_000)
    room.leave(ids[0] as string, 30_000, away * 1000)
    together(80_000)
    together(92_000)
    await room.run(60_000, 250)
    expect(await lastApart(room, ids.slice(2), 120)).toBe(0)
  })

  it('of sixty is not moved by a lowest id that sends frames nobody can open: one member asks, and the answer is enough for all', { timeout: 240_000 }, async () => {
    const [lowest, ...others] = SIXTY as [string, ...string[]]
    const room = await formed(SIXTY, {}, 10)
    const from = room.now
    room.sendsGarbage(lowest)
    expect(await lastApart(room, others, 60)).toBe(0)
    expect(sent(room, from, 'offeredAt')).toBe(1)
    expect(sent(room, from, 'committedAt')).toBe(1)
    expect(others.reduce((sum, id) => sum + (room.tabs.get(id)?.startOvers ?? 0), 0)).toBe(0)
  })

  it('of forty-five is whole again as soon as a small one after the two lowest reloaded, with a handful of commits', { timeout: 240_000 }, async () => {
    const room = await formed(FORTY_FIVE, {}, 10)
    const from = room.now
    pick(FORTY_FIVE, [0, 1]).forEach((id, order) => room.reload(id, order * 200, 300))
    expect(await lastApart(room, FORTY_FIVE, 40)).toBeLessThanOrEqual(15)
    expect(sent(room, from, 'committedAt')).toBeLessThan(25)
  })
})

describe('tabs that still run the version before this one', () => {
  // Right after an update the members who click "reload" come back with this
  // version while the others still have the old page: it neither says who cannot
  // be opened nor asks the lowest id.
  async function splitWith(members: number, old: number[]): Promise<boolean> {
    const ids = idsOf(members)
    const room = await formed(ids, { old: pick(ids, old) })
    pick(ids, [0, 1]).forEach((id, order) => room.reload(id, order * 200, 300))
    return await room.healedAfter(LIMIT_MS) > 60
  }

  it('heal when the members that stayed run this version, whatever the ones that reloaded run', { timeout: 120_000 }, async () => {
    expect(await splitWith(4, [0, 1])).toBe(false)
    expect(await splitWith(4, [0])).toBe(false)
    expect(await splitWith(3, [0, 1])).toBe(false)
  })

  it('leave the Talk as split as before when all that stayed run the old version, until they reload', { timeout: 120_000 }, async () => {
    // Only the old pages could tell: the ones that reloaded are in the lowest id's group already.
    expect(await splitWith(4, [2, 3])).toBe(true)
    const room = talk as ReloadTalk
    const lost = [...room.tabs.values()].reduce((sum, tab) => sum + tab.startOvers, 0)
    expect(lost, 'nobody is restless about it').toBe(0)
    const ids = idsOf(4)
    for (const id of pick(ids, [2, 3])) room.update(id)
    pick(ids, [2, 3]).forEach((id, order) => room.reload(id, order * 500, 300))
    expect(await room.healedAfter(LIMIT_MS)).toBeLessThan(60)
  })
})
