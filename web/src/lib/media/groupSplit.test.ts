// A Talk that split although every member's tree holds the room's lowest id: who
// asks that id to let it in, when, and which answer it takes; and members the
// server does not list for a moment because it restarted.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { fixtureId } from '../../test-fixtures.fixture'
import { HANDSHAKE_MAX_BYTES } from './bounds'
import type { MediaGroup } from './group'
import { FAKED, START, aliceId, bobId, carolId, closeAll, daveId, kinds, only, open, sideDoor, signerOf, threeInOne } from './groupPairs.fixture'

const previous = globalThis.crypto

beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })
afterEach(() => { vi.useRealTimers() })

const trio = [aliceId, bobId, carolId]
/** The frames of Alice stopped opening after everything the group has seen of her. */
const SINCE = START + 1
/** So long after that, whoever hears it may ask. */
const OVERDUE = 60_000
const inside = (group: MediaGroup) => group as unknown as { hello(): Uint8Array, commit(proposals: unknown[]): Promise<Uint8Array[]> }
const at = (ms: number) => { vi.setSystemTime(START + ms) }
/** A new page of `id` with a group of its own; `shown` is a commit of it. */
async function pageOf(id: string) {
  const page = await open(id)
  const hello = only(await page.sync(trio), 'mls_key_package')
  await page.sync([id])
  await page.sync(trio)
  return { page, hello, show: async () => (await inside(page).commit([]))[0] as Uint8Array }
}

/** Alice's page is a new one with a group of its own, and nobody replaced the leaf she had: Bob is next in line but does not act (his tab is reloading as well). */
async function aliceElsewhere() {
  const world = await threeInOne()
  await world.alice.close()
  const alice = await pageOf(aliceId)
  await world.carol.receive(aliceId, alice.hello)
  return { ...world, back: alice.page, alice }
}

/** The same, and Carol has asked: Alice's page showed its group, with a commit that is none of Carol's group. */
async function carolAsked() {
  const world = await aliceElsewhere()
  const asked = only(await world.carol.receive(aliceId, await world.alice.show()), 'mls_key_package')
  return { ...world, asked }
}

describe('a member whose tree holds the lowest id, while that id lives in another group', () => {
  it('asks it, stays where it is, and takes the welcome', async () => {
    const { back, bob, carol, asked } = await carolAsked()
    expect((await carol.maintain()).verification?.members).toEqual(trio)
    const welcome = only(await back.receive(carolId, asked), 'mls_welcome')
    expect((await carol.receive(aliceId, welcome)).verification?.members).toEqual([aliceId, carolId])
    await closeAll(back, bob, carol)
  }, 60_000)

  it('asks on a tick when the welcome of its group is what showed it, 8 s after the new page', async () => {
    const { back, bob, carol } = await aliceElsewhere()
    // Alice lets Dave in: Carol sees the welcome, and the commit for it is lost.
    const dave = await open(daveId)
    await carol.receive(aliceId, await sideDoor(back, inside(dave).hello()))
    at(7000)
    expect(kinds(await carol.maintain())).not.toContain('mls_key_package')
    at(8000)
    expect(kinds(await carol.maintain())).toContain('mls_key_package')
    await closeAll(back, bob, carol, dave)
  }, 60_000)

  it('asks nobody when the next in line took the new tab in', async () => {
    const { alice, bob, carol } = await threeInOne()
    await alice.close()
    const { page, hello } = await pageOf(aliceId)
    await carol.receive(aliceId, hello)
    const swapped = await bob.receive(aliceId, hello)
    await carol.receive(bobId, only(swapped, 'mls_public_message'))
    at(9000)
    expect(kinds(await carol.maintain())).not.toContain('mls_key_package')
    await closeAll(page, bob, carol)
  }, 60_000)

  it('asks again only after 30 s, then 60 s, each time with a new package under the key of its leaf', async () => {
    const { alice, bob, carol } = await threeInOne()
    const offers: { at: number, wire: Uint8Array }[] = []
    for (let second = 0; second < 200; second++) {
      at(OVERDUE + second * 1000)
      const step = await carol.apart(SINCE)
      expect(step.verification?.members).toEqual(trio)
      for (const wire of step.wires) offers.push({ at: second, wire })
    }
    expect(offers.map(offer => offer.at)).toEqual([0, 30, 90])
    expect(new Set(offers.map(offer => String(offer.wire))).size).toBe(3)
    expect(new Set(offers.map(offer => String(signerOf(offer.wire)))).size).toBe(1)
    // To the others of its group such a package says nothing while they have no doubt of their own.
    for (const { wire } of offers) expect(kinds(await bob.receive(carolId, wire))).toEqual([])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('shows its group when it is the lowest id itself: with an empty commit the others follow, as rarely', async () => {
    const { alice, bob, carol } = await threeInOne()
    const times: number[] = []
    for (let second = 0; second < 100; second++) {
      at(second * 1000)
      const step = await alice.apart(SINCE)
      if (!step.wires.length) continue
      times.push(second)
      expect(kinds(step)).toEqual(['mls_public_message'])
      for (const group of [bob, carol]) {
        const followed = await group.receive(aliceId, only(step, 'mls_public_message'))
        expect(followed.verification?.code).toBe(step.verification?.code)
        // Nobody was removed: the epoch before goes on for a moment, so nothing is lost on the way.
        expect(followed.soft).toBe(true)
      }
    }
    expect(times).toEqual([0, 30, 90])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('does neither alone in its group, nor after the call ended', async () => {
    vi.useFakeTimers({ toFake: FAKED, now: START })
    const alice = await open(aliceId)
    await alice.sync([aliceId])
    await alice.sync([aliceId, bobId])
    expect((await alice.apart(SINCE)).wires).toEqual([])
    await alice.close()
    expect((await alice.apart(SINCE)).wires).toEqual([])
  }, 60_000)
})

describe('a commit of the lowest id that is not for my group', () => {
  it('says at once that it lives in another one: everybody asks it in the same moment, and they move together', async () => {
    const { alice, bob, carol } = await threeInOne()
    // Bob and Carol went on while Alice's connection was gone.
    await carol.receive(bobId, (await inside(bob).commit([]))[0] as Uint8Array)
    // Long enough ago that Alice's commit does not simply win over Bob's.
    at(11_000)
    const shown = only(await alice.apart(SINCE), 'mls_public_message')
    const [bobAsks, carolAsks] = [only(await bob.receive(aliceId, shown), 'mls_key_package'), only(await carol.receive(aliceId, shown), 'mls_key_package')]
    await bob.receive(carolId, carolAsks)
    await carol.receive(bobId, bobAsks)
    // Alice lets them in one after the other. Carol sees the commit for Bob before her own welcome and does not start over for it.
    const heldAll: boolean[] = []
    for (const [id, question] of [[bobId, bobAsks], [carolId, carolAsks]] as const) {
      const step = await alice.receive(id, question)
      for (const wire of [only(step, 'mls_welcome'), only(step, 'mls_public_message')]) for (const group of [bob, carol]) heldAll.push((await group.receive(aliceId, wire)).epoch !== null)
    }
    expect(heldAll).not.toContain(false)
    const codes = await Promise.all([alice, bob, carol].map(async group => (await group.sync(trio)).verification?.code))
    expect(new Set(codes).size).toBe(1)
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('says nothing about an epoch before I came into the group, unless one of the group has just asked', async () => {
    const { alice, bob, carol } = await threeInOne()
    const early = (await inside((await pageOf(aliceId)).page).commit([]))[0] as Uint8Array
    expect(kinds(await carol.receive(aliceId, early))).toEqual([])
    await carol.receive(bobId, inside(bob).hello())
    expect(kinds(await carol.receive(aliceId, early))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('or that id has come back with a new page since', async () => {
    const { alice, bob, carol } = await threeInOne()
    const early = (await inside((await pageOf(aliceId)).page).commit([]))[0] as Uint8Array
    const back = await pageOf(aliceId)
    await carol.receive(aliceId, back.hello)
    expect(kinds(await carol.receive(aliceId, early))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol, back.page)
  }, 60_000)

  it('says nothing when somebody else sends it, or when it is one that led to my own group, however often it comes', async () => {
    const { alice, bob, carol } = await threeInOne()
    const old = (await inside(bob).commit([]))[0] as Uint8Array
    await carol.receive(aliceId, (await inside(alice).commit([]))[0] as Uint8Array)
    expect(kinds(await carol.receive(bobId, old))).toEqual([])
    const page = await open(carolId)
    const swapped = await alice.receive(carolId, only(await page.sync(trio), 'mls_key_package'))
    await page.receive(aliceId, only(swapped, 'mls_welcome'))
    for (let again = 0; again < 2; again++) expect(kinds(await page.receive(aliceId, only(swapped, 'mls_public_message')))).toEqual([])
    await closeAll(alice, bob, carol, page)
  }, 60_000)
})

describe('whom it asks', () => {
  it('each lowest id with a wait of its own: whoever has asked one may ask the next that becomes the lowest at once', async () => {
    vi.useFakeTimers({ toFake: FAKED, now: START })
    // Alice is away; Bob is the lowest, and Carol asks him in vain.
    const { alice, bob, carol } = await threeInOne()
    await carol.sync([bobId, carolId])
    at(OVERDUE)
    expect(kinds(await carol.apart(SINCE))).toEqual(['mls_key_package'])
    at(OVERDUE + 1000)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    await carol.sync(trio)
    expect(kinds(await carol.apart(SINCE))).toEqual(['mls_key_package'])
    // Going back and forth between them makes neither wait any shorter.
    for (const roster of [[bobId, carolId], trio, [bobId, carolId], trio]) {
      await carol.sync(roster)
      expect(kinds(await carol.apart(SINCE))).toEqual([])
    }
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('not a page that has shown no group since it loaded, until it has been there for 90 s', async () => {
    const { back, bob, carol } = await aliceElsewhere()
    at(60_000)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    at(89_000)
    expect(kinds(await carol.maintain())).not.toContain('mls_key_package')
    at(90_000)
    expect(kinds(await carol.maintain())).toContain('mls_key_package')
    await closeAll(back, bob, carol)
  }, 60_000)

  it('not a page that has only just replaced another, though that one had shown a group; it asks the new one as soon as that shows one', async () => {
    const { back, bob, carol } = await carolAsked()
    at(9000)
    const next = await pageOf(aliceId)
    await carol.receive(aliceId, next.hello)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    // The wait of 30 s was for the page before.
    expect(kinds(await carol.receive(aliceId, await next.show()))).toEqual(['mls_key_package'])
    await closeAll(back, bob, carol, next.page)
  }, 60_000)

  it('not the third page of a member within five minutes, whatever it shows, until it has stayed for 90 s', async () => {
    const { back, bob, carol } = await carolAsked()
    const pages = [back]
    for (const second of [10, 20]) {
      at(second * 1000)
      const next = await pageOf(aliceId)
      pages.push(next.page)
      await carol.receive(aliceId, next.hello)
      at(second * 1000 + 1)
      await carol.receive(aliceId, await next.show())
    }
    at(60_000)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    at(20_000 + 90_000)
    expect(kinds(await carol.apart(SINCE))).toEqual(['mls_key_package'])
    await closeAll(...pages, bob, carol)
  }, 60_000)
})

describe('one member of a group asks first', () => {
  it('the one with the lowest id of those who cannot open its frames, after 8 s', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(8000)
    expect(kinds(await bob.apart(SINCE))).toEqual([])
    at(8001)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    expect(kinds(await bob.apart(SINCE))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('the next in line a second later when nobody has asked by then, and not while a question is open', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(9000)
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    at(9001)
    await carol.receive(bobId, only(await bob.apart(SINCE), 'mls_key_package'))
    expect(kinds(await carol.apart(SINCE))).toEqual([])
    // Nothing came of it within 5 s.
    at(14_001)
    expect(kinds(await carol.apart(SINCE))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('and when the answer shows that the lowest id is in their group, nobody asks about its frames for five minutes', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(8001)
    const question = only(await bob.apart(SINCE), 'mls_key_package')
    await carol.receive(bobId, question)
    const answer = await alice.receive(bobId, question)
    for (const group of [bob, carol]) for (const wire of [only(answer, 'mls_welcome'), only(answer, 'mls_public_message')]) await group.receive(aliceId, wire)
    for (const group of [bob, carol]) {
      for (const ms of [20_000, 60_000, 308_000]) {
        at(ms)
        expect(kinds(await group.apart(SINCE))).toEqual([])
      }
      // Frames that opened after that and then stopped are another matter.
      expect(kinds(await group.apart(START + 200_000))).toEqual(['mls_key_package'])
    }
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('a member that asks all the time holds the others up for 15 s and no longer', async () => {
    const { alice, bob, carol } = await threeInOne()
    const asked: number[] = []
    for (let second = 0; second < 40; second++) {
      at(second * 1000)
      if (second % 2 === 0) await carol.receive(bobId, inside(bob).hello())
      if (kinds(await carol.apart(SINCE)).length) asked.push(second)
    }
    // Its turn came after 9 s.
    expect(asked).toEqual([25])
    await closeAll(alice, bob, carol)
  }, 60_000)
})

describe('the others see by the answer that the lowest id is elsewhere, and all ask in that moment', () => {
  it('when its commit is for the epoch they are in, but not for their group', async () => {
    const other = await threeInOne()
    const foreign = (await inside(other.alice).commit([]))[0] as Uint8Array
    const { alice, bob, carol } = await threeInOne()
    expect(kinds(await carol.receive(aliceId, foreign))).toEqual(['mls_key_package'])
    // The same from somebody else says nothing.
    expect(kinds(await bob.receive(carolId, foreign))).toEqual([])
    await closeAll(alice, bob, carol, other.alice, other.bob, other.carol)
  }, 60_000)

  it('when its commit is ahead of them and one of them has just asked; else they missed one and start over', async () => {
    const { alice, bob, carol } = await threeInOne()
    const ahead: Uint8Array[] = []
    for (let k = 0; k < 2; k++) ahead.push((await inside(alice).commit([]))[0] as Uint8Array)
    await carol.receive(bobId, inside(bob).hello())
    const asks = await carol.receive(aliceId, ahead[1] as Uint8Array)
    expect(kinds(asks)).toEqual(['mls_key_package'])
    expect(asks.verification?.members).toEqual(trio)
    const startsOver = await bob.receive(aliceId, ahead[1] as Uint8Array)
    expect(kinds(startsOver)).toEqual(['mls_key_package'])
    expect(startsOver.verification).toBeNull()
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('when their tree does not have it: if one of them has asked and its frames do not open here either, not on its word alone', async () => {
    const { alice, bob, carol } = await threeInOne()
    const foreign = (await inside(alice).commit([]))[0] as Uint8Array
    // Alice's connection was gone, and Bob took her out.
    await carol.sync([bobId, carolId])
    await carol.receive(bobId, only(await bob.sync([bobId, carolId]), 'mls_public_message'))
    await carol.sync(trio)
    expect(kinds(await carol.receive(aliceId, foreign))).toEqual([])
    expect(carol.hearsNot(true)).toBe(false)
    expect(kinds(await carol.receive(aliceId, foreign))).toEqual([])
    await carol.receive(bobId, inside(bob).hello())
    // She could open Alice's frames until now: her call confirms it up to a second later.
    expect(carol.hearsNot(false)).toBe(false)
    expect(kinds(await carol.receive(aliceId, foreign))).toEqual([])
    expect(carol.hearsNot(true)).toBe(true)
    expect(kinds(await carol.confirmed())).toEqual(['mls_key_package'])
    expect(carol.hearsNot(true)).toBe(false)
    // Bob knows already when the commit comes.
    await bob.sync(trio)
    bob.hearsNot(true)
    await bob.receive(carolId, inside(carol).hello())
    expect(kinds(await bob.receive(aliceId, foreign))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol)
  }, 60_000)
})

describe('the lowest id lets in many at once', () => {
  it('those who ask together, with one commit', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(OVERDUE)
    for (const [id, group] of [[bobId, bob], [carolId, carol]] as const) await alice.receive(id, only(await group.apart(SINCE), 'mls_key_package'), true)
    const step = await alice.sync(trio)
    expect(kinds(step)).toEqual(['mls_welcome', 'mls_public_message'])
    for (const group of [bob, carol]) expect((await group.receive(aliceId, only(step, 'mls_welcome'))).verification?.code).toBe(step.verification?.code)
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('one by one when a package among them is bad', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(OVERDUE)
    const [good, bad] = [only(await bob.apart(SINCE), 'mls_key_package'), only(await carol.apart(SINCE), 'mls_key_package').slice()]
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1
    await alice.receive(carolId, bad, true)
    await alice.receive(bobId, good, true)
    const step = await alice.sync(trio)
    expect((await bob.receive(aliceId, only(step, 'mls_welcome'))).verification?.code).toBe(step.verification?.code)
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('and a member that has just asked again when it comes back with a new page: a question does not use up its turn', async () => {
    const { alice, bob, carol } = await threeInOne()
    at(OVERDUE)
    expect(kinds(await alice.receive(carolId, only(await carol.apart(SINCE), 'mls_key_package')))).toEqual(['mls_welcome', 'mls_public_message'])
    const page = await open(carolId)
    expect(kinds(await alice.receive(carolId, only(await page.sync(trio), 'mls_key_package')))).toEqual(['mls_welcome', 'mls_public_message'])
    await closeAll(alice, bob, carol, page)
  }, 60_000)

  it('and ninety newcomers, in as many commits as fit into a handshake each', { timeout: 60_000 }, async () => {
    vi.useFakeTimers({ toFake: FAKED, now: START })
    const lead = await open(aliceId)
    await lead.sync([aliceId])
    const ids = Array.from({ length: 90 }, (_, index) => fixtureId(index + 100))
    await lead.sync([aliceId, ...ids])
    for (const id of ids) {
      const page = await open(id)
      await lead.receive(id, only(await page.sync([aliceId, id]), 'mls_key_package'), true)
      await page.close()
    }
    const step = await lead.sync([aliceId, ...ids])
    expect(kinds(step)).toEqual(Array.from({ length: 5 }, () => ['mls_welcome', 'mls_public_message']).flat())
    expect(step.verification?.members).toHaveLength(91)
    expect(Math.max(...step.wires.map(wire => wire.length))).toBeLessThan(HANDSHAKE_MAX_BYTES)
    await lead.close()
  })
})

describe('which answer it takes', () => {
  it('only one to its question: not a welcome it did not ask for, and none from anybody else', async () => {
    const { back, alice, bob, carol } = await aliceElsewhere()
    const unasked = await carol.receive(aliceId, await sideDoor(back, inside(carol).hello()))
    expect(unasked.verification?.members).toEqual(trio)
    const asked = only(await carol.receive(aliceId, await alice.show()), 'mls_key_package')
    const other = await open(bobId)
    await other.sync([bobId])
    expect((await carol.receive(bobId, await sideDoor(other, asked))).verification?.members).toEqual(trio)
    const answer = only(await back.receive(carolId, asked), 'mls_welcome')
    expect((await carol.receive(aliceId, answer)).verification?.members).toEqual([aliceId, carolId])
    await closeAll(back, bob, carol, other)
  }, 60_000)

  it('not one that comes later than 10 s, and a little more for each member of the Talk', async () => {
    const late = async (ms: number) => {
      const { back, bob, carol, asked } = await carolAsked()
      const answer = only(await back.receive(carolId, asked), 'mls_welcome')
      at(ms)
      const members = (await carol.receive(aliceId, answer)).verification?.members
      await closeAll(back, bob, carol)
      return members
    }
    expect(await late(10_600)).toEqual([aliceId, carolId])
    expect(await late(10_601)).toEqual(trio)
  }, 60_000)

  it('not one of an id that is not the lowest any more', async () => {
    vi.useFakeTimers({ toFake: FAKED, now: START })
    // Bob leads; Carol asks him, and then Alice, who is lower, comes into the Talk.
    const [bob, carol] = [await open(bobId), await open(carolId)]
    await bob.sync([bobId])
    await bob.sync([bobId, carolId])
    const joined = await bob.receive(carolId, only(await carol.sync([bobId, carolId]), 'mls_key_package'))
    await carol.receive(bobId, only(joined, 'mls_welcome'))
    at(OVERDUE)
    const asked = only(await carol.apart(SINCE), 'mls_key_package')
    const elsewhere = await open(bobId)
    await elsewhere.sync([bobId])
    const answer = await sideDoor(elsewhere, asked)
    const before = (await carol.sync(trio)).verification?.code
    expect((await carol.receive(bobId, answer)).verification?.code).toBe(before)
    await closeAll(bob, carol, elsewhere)
  }, 60_000)

  it('not one of the page that replaced the one it asked', async () => {
    const { back, bob, carol, asked } = await carolAsked()
    const next = await pageOf(aliceId)
    const answer = await sideDoor(next.page, asked)
    at(2000)
    await carol.receive(aliceId, next.hello)
    expect((await carol.receive(aliceId, answer)).verification?.members).toEqual(trio)
    await closeAll(back, bob, carol, next.page)
  }, 60_000)
})

describe('members the server does not list although nobody says that they left', () => {
  it('are not taken out, not even with the commit that swaps another\'s leaf', async () => {
    const { alice, bob, carol } = await threeInOne()
    expect(kinds(await alice.sync([aliceId, bobId], false, [carolId]))).toEqual([])
    const page = await open(bobId)
    const swapped = await alice.receive(bobId, only(await page.sync(trio), 'mls_key_package'))
    expect(swapped.verification?.members).toEqual(trio)
    await closeAll(alice, bob, carol, page)
  }, 60_000)

  it('are taken out as soon as they are not waited for any more', async () => {
    const { alice, bob, carol } = await threeInOne()
    await alice.sync([aliceId, bobId], false, [carolId])
    const removed = await alice.sync([aliceId, bobId])
    expect(kinds(removed)).toEqual(['mls_public_message'])
    expect(removed.verification?.members).toEqual([aliceId, bobId])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('go with the commit of a member that does not wait: what others may do is judged by the server\'s list alone', async () => {
    const { alice, bob, carol } = await threeInOne()
    await bob.sync([aliceId, bobId], false, [carolId])
    const removed = await alice.sync([aliceId, bobId])
    const followed = await bob.receive(aliceId, only(removed, 'mls_public_message'))
    expect(followed.verification?.members).toEqual([aliceId, bobId])
    expect(followed.verification?.code).toBe(removed.verification?.code)
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('are let in by nobody: neither by a commit of another, nor by the one who commits', async () => {
    const { alice, bob, carol } = await threeInOne()
    const four = [...trio, daveId]
    const dave = await open(daveId)
    const hello = only(await dave.sync(four), 'mls_key_package')
    await alice.sync(four)
    await bob.sync(four)
    await bob.receive(daveId, hello, true)
    // The server restarts before Alice's commit reaches Bob: its list has no Dave.
    await bob.sync(trio, false, [daveId])
    const added = await alice.receive(daveId, hello)
    expect((await bob.receive(aliceId, only(added, 'mls_public_message'))).verification?.members).toEqual(trio)
    // The same from the side of the one who commits.
    const lead = await open(aliceId)
    await lead.sync([aliceId])
    await lead.sync([aliceId, daveId])
    await lead.receive(daveId, hello, true)
    expect(kinds(await lead.sync([aliceId], false, [daveId]))).toEqual([])
    await closeAll(alice, bob, carol, dave, lead)
  }, 60_000)

  it('are waited for by nobody: the next in line lets others in and takes out who is gone', async () => {
    const { alice, bob, carol } = await threeInOne()
    const dave = await open(daveId)
    const hello = only(await dave.sync([bobId, daveId]), 'mls_key_package')
    await bob.receive(daveId, hello, true)
    // Alice is on her way, Carol left, Dave came in.
    const step = await bob.sync([bobId, daveId], false, [aliceId])
    expect(step.verification?.members).toEqual([aliceId, bobId, daveId])
    await closeAll(alice, bob, carol, dave)
  }, 60_000)
})
