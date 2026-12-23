// The server restarts under a Talk, as at every update, and nobody reloads: it
// forgets who is in the Talk, and its list fills up as the members come back.
// Nobody may take that list for the others having left (see
// stores/voice/awaited.ts), and nobody who really is gone may stay for it.
// The real call on production timing and a fake clock (reloadTalk.fixture.ts).
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { SEAT_GRACE_MS } from '../../stores/voice/awaited'
import { PING_MS, ReloadTalk, type TalkOptions } from './reloadTalk.fixture'

const previous = globalThis.crypto
beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })

let talk: ReloadTalk | null = null
afterEach(async () => { await close() })

async function close() {
  await talk?.close()
  talk = null
}

const idsOf = (members: number) => Array.from({ length: members }, (_, index) => fixtureId(index + 1))

async function formed(ids: string[], options: TalkOptions = {}): Promise<ReloadTalk> {
  await close()
  talk = new ReloadTalk(ids, options)
  await talk.form()
  expect(talk.agreed()).toBe(true)
  return talk
}

/** The orders the members come back in, by index: the lowest id first, last and in the middle. */
const ORDERS: Record<number, number[][]> = {
  3: [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]],
  4: [[0, 1, 2, 3], [1, 2, 3, 0], [2, 0, 3, 1], [3, 2, 1, 0]],
  5: [[0, 1, 2, 3, 4], [1, 3, 4, 2, 0], [2, 4, 0, 1, 3], [4, 3, 2, 1, 0]],
}

/** When each member is back: the first after `down`, the last `spread` ms later. */
function returns(ids: string[], order: number[], down: number, spread: number): Map<string, number> {
  return new Map(order.map((index, rank) => [ids[index] as string, down + Math.round(rank * spread / (order.length - 1))]))
}

const lossesOf = (room: ReloadTalk) => [...room.tabs.values()].reduce((sum, tab) => sum + tab.startOvers, 0)

describe('the server restarts and everybody comes back within the seat grace', () => {
  const away = [1000, 2000, 5000, 14_000].flatMap(down => [0, 4000, 10_000].map(spread => ({ down, spread })))

  it.each([3, 4, 5])('a Talk of %i goes on with the keys it had: no member is without them, and none gets new ones', { timeout: 120_000 }, async (members) => {
    const ids = idsOf(members)
    for (const { down, spread } of away) for (const order of ORDERS[members] as number[][]) {
      const room = await formed(ids)
      const before = room.views().get(ids[0] as string)
      room.restart(returns(ids, order, down, spread))
      await room.run(down + spread + 8000, 100)
      const seen = `away ${down}, spread ${spread}, order ${order.join()}`
      expect([...room.views().values()], seen).toEqual(ids.map(() => before))
      expect(lossesOf(room), seen).toBe(0)
    }
  })
})

describe('the server is away for longer than it keeps a seat', () => {
  const late = [{ down: 25_000, spread: 15_000 }, { down: 31_000, spread: 0 }, { down: 31_000, spread: 10_000 }, { down: 90_000, spread: 20_000 }]

  it.each([
    { members: 3, silent: [] }, { members: 4, silent: [] }, { members: 5, silent: [] },
    { members: 3, silent: [0] }, { members: 5, silent: [0, 1, 2, 3, 4] },
  ])('$members members (silent: $silent) join the group anew and hear each other within 15 s', { timeout: 120_000 }, async ({ members, silent }) => {
    const ids = idsOf(members)
    for (const { down, spread } of late) for (const order of ORDERS[members] as number[][]) {
      const room = await formed(ids, { silent: silent.map(index => ids[index] as string) })
      room.restart(returns(ids, order, down, spread))
      await room.run(down + spread, 250)
      expect(await room.until(() => room.agreed(), 60_000, 250), `away ${down}, spread ${spread}, order ${order.join()}`).toBeLessThan(15_000)
    }
  })
})

describe('members who do not come back', () => {
  it('are taken out when the server would have given up their seat, by every member at the same time', { timeout: 60_000 }, async () => {
    const ids = idsOf(4)
    for (const gone of [0, 2]) {
      const room = await formed(ids)
      const left = ids.filter((_, index) => index !== gone)
      room.restart(new Map(left.map((id, rank) => [id, 2000 + rank * 3000])))
      await room.run(SEAT_GRACE_MS - PING_MS - 1000, 100)
      for (const id of left) expect(room.holders(id), `member ${id.slice(-2)} still waits`).toContain(ids[gone])
      await room.run(3000, 100)
      for (const id of left) expect(room.holders(id), `member ${id.slice(-2)} waits no longer`).toEqual(left)
      expect(room.agreed(left)).toBe(true)
    }
  })
})

describe('a member that is banned or removed loses the keys as fast as ever', () => {
  const HOSTILE = 2
  /** The ms until none of the others uses keys that the banned member has, from the ban on. */
  const goneAfter = (room: ReloadTalk, ids: string[], among: string[]) =>
    room.until(() => among.every(id => !room.holders(id).includes(ids[HOSTILE] as string)), 60_000, 10)

  async function withoutRestart(ids: string[]): Promise<number> {
    const room = await formed(ids)
    room.ban(ids[HOSTILE] as string)
    return goneAfter(room, ids, ids.filter((_, index) => index !== HOSTILE))
  }

  it('while the others wait for it after a restart: with the ban, not with the end of the wait', { timeout: 60_000 }, async () => {
    const ids = idsOf(4)
    const usual = await withoutRestart(ids)
    expect(usual).toBeLessThan(200)
    const others = ids.filter((_, index) => index !== HOSTILE)
    const room = await formed(ids)
    room.restart(new Map(others.map((id, rank) => [id, 2000 + rank * 500])))
    await room.run(6000, 100)
    for (const id of others) expect(room.holders(id)).toContain(ids[HOSTILE])
    room.ban(ids[HOSTILE] as string)
    expect(await goneAfter(room, ids, others)).toBeLessThanOrEqual(usual)
  })

  it('after it came back from the restart', { timeout: 60_000 }, async () => {
    const ids = idsOf(4)
    const usual = await withoutRestart(ids)
    const room = await formed(ids)
    room.restart(new Map(ids.map((id, rank) => [id, 2000 + rank * 500])))
    await room.run(6000, 100)
    room.ban(ids[HOSTILE] as string)
    expect(await goneAfter(room, ids, ids.filter((_, index) => index !== HOSTILE))).toBeLessThanOrEqual(usual)
  })

  it.each(['ban', 'kick'] as const)('by a %s while my own socket was down, the server running on: with the first list I get', { timeout: 60_000 }, async (removal) => {
    const ids = idsOf(3)
    const me = ids[0] as string
    const room = await formed(ids)
    room.dropSocket(me, 5000)
    await room.run(2000, 100)
    room[removal](ids[HOSTILE] as string)
    await room.run(2990, 10)
    expect(room.holders(me)).toContain(ids[HOSTILE])
    expect(await goneAfter(room, ids, [me])).toBeLessThan(200)
  })
})

describe('a laptop that slept', () => {
  /** How long the member, awake again, uses a key that the one who was kicked meanwhile has, in ms. */
  async function usesOldKeyFor(slept: number, old: boolean, restarted: boolean): Promise<number> {
    const ids = idsOf(4)
    const [me, gone] = [ids[0], ids[2]] as [string, string]
    const room = await formed(ids, old ? { old: [me] } : {})
    if (restarted) {
      room.sleep(me, slept, false)
      room.restart(new Map(ids.filter(id => id !== me).map((id, rank) => [id, 2000 + rank * 300])))
    } else room.sleep(me, slept, true)
    room.after(4000, () => room.kick(gone))
    await room.run(slept, 250)
    return room.until(() => !room.holders(me).includes(gone) || room.sealsNothing(me), 60_000, 50)
  }

  it.each([
    { slept: 120_000, restarted: true }, { slept: 3_600_000, restarted: true },
    { slept: 120_000, restarted: false }, { slept: 20_000, restarted: true },
  ])('for $slept ms (server restarted: $restarted) does not use the key of a kicked member any longer than before', { timeout: 120_000 }, async ({ slept, restarted }) => {
    const before = await usesOldKeyFor(slept, true, restarted)
    expect(await usesOldKeyFor(slept, false, restarted)).toBeLessThanOrEqual(before)
  })
})

describe('while the lowest id is still on its way', () => {
  it('a banned member loses the keys at once all the same', { timeout: 60_000 }, async () => {
    const ids = idsOf(4)
    const [banned, others] = [ids[2] as string, [ids[1], ids[3]] as string[]]
    const room = await formed(ids)
    room.restart(new Map(ids.slice(1).map((id, rank) => [id, 2000 + rank * 500])))
    await room.run(6000, 100)
    room.ban(banned)
    expect(await room.until(() => others.every(id => !room.holders(id).includes(banned)), 60_000, 10)).toBeLessThan(200)
  })

  it('a member that reloads is with those who are back within 3 s, and the lowest id within 12 s of its return', { timeout: 120_000 }, async () => {
    for (const members of [3, 5]) for (const reloads of [1, members - 1]) for (const back of [12_000, 25_000]) for (const at of [3000, 8000]) {
      const ids = idsOf(members)
      const here = ids.slice(1)
      const room = await formed(ids)
      room.restart(new Map([...here.map((id, rank) => [id, 1500 + rank * 400] as const), [ids[0] as string, back]]))
      await room.run(at, 100)
      room.reload(ids[reloads] as string, 0, 700)
      const seen = `${members} members, ${reloads} reloads at ${at}, the lowest back at ${back}`
      await room.run(1400, 100)
      expect(await room.until(() => room.agreed(here), 30_000, 100), seen).toBeLessThan(3000)
      await room.run(back - (room.now - (room.restartedAt ?? 0)), 100)
      expect(await room.until(() => room.agreed(), 60_000, 100), seen).toBeLessThan(12_000)
    }
  })
})

describe('the day of an update: the tabs still run the version before', () => {
  it('one old tab among new ones does not leave the Talk split', { timeout: 120_000 }, async () => {
    // It takes out everybody it does not see listed, as it always did. The others keep together, and it is let in again.
    for (const members of [3, 5]) for (const old of [0, 1, members - 1]) for (const order of ORDERS[members] as number[][]) {
      const ids = idsOf(members)
      const room = await formed(ids, { old: [ids[old] as string] })
      room.restart(returns(ids, order, 3000, 4000))
      await room.run(7000, 100)
      const seen = `${members} members, old ${old}, order ${order.join()}`
      expect(await room.until(() => room.agreed(), 90_000, 250), seen).toBeLessThan(90_000)
    }
  })

  it('one new tab with the lowest id among old ones does not leave the Talk split', { timeout: 120_000 }, async () => {
    // The old tabs regroup without it. It shows them that it holds a group, and they come to it by their own rule.
    for (const members of [3, 4, 5]) for (const order of ORDERS[members] as number[][]) {
      const ids = idsOf(members)
      const room = await formed(ids, { old: ids.slice(1) })
      room.restart(returns(ids, order, 3000, 4000))
      await room.run(7000, 100)
      expect(await room.until(() => room.agreed(), 60_000, 250), `${members} members, order ${order.join()}`).toBeLessThan(60_000)
    }
  })

  it('everybody hears everybody once the members have reloaded into the new version', { timeout: 120_000 }, async () => {
    for (const members of [3, 5]) for (const order of ORDERS[members] as number[][]) {
      const ids = idsOf(members)
      const room = await formed(ids, { old: ids })
      room.restart(returns(ids, order, 3000, 4000))
      order.forEach((index, rank) => {
        const at = 12_000 + rank * 1500
        room.after(at, () => { room.update(ids[index] as string) })
        room.reload(ids[index] as string, at, 800)
      })
      await room.run(12_000 + members * 1500 + 1500, 100)
      expect(await room.until(() => room.agreed(), 60_000, 250), `${members} members, order ${order.join()}`).toBeLessThan(60_000)
    }
  })
})
