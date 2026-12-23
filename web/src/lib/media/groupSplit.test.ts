// A Talk that split although every member's tree holds the room's lowest id: who
// asks that id to let it in, when, and which answer it takes; and members the
// server does not list for a moment because it restarted.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MediaGroup } from './group'
import { FAKED, START, aliceId, bobId, carolId, closeAll, daveId, kinds, only, open, sideDoor, signerOf, threeInOne } from './groupPairs.fixture'

const previous = globalThis.crypto

beforeAll(() => { vi.stubGlobal('crypto', webcrypto) })
afterAll(() => { vi.stubGlobal('crypto', previous) })
afterEach(() => { vi.useRealTimers() })

const trio = [aliceId, bobId, carolId]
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
      at(second * 1000)
      const step = await carol.apart()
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
      const step = await alice.apart()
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
    expect((await alice.apart()).wires).toEqual([])
    await alice.close()
    expect((await alice.apart()).wires).toEqual([])
  }, 60_000)
})

describe('a commit of the lowest id that is not for my group', () => {
  it('says at once that it lives in another one: everybody asks it in the same moment, and they move together', async () => {
    const { alice, bob, carol } = await threeInOne()
    // Bob and Carol went on while Alice's connection was gone.
    await carol.receive(bobId, (await inside(bob).commit([]))[0] as Uint8Array)
    // Long enough ago that Alice's commit does not simply win over Bob's.
    at(11_000)
    const shown = only(await alice.apart(), 'mls_public_message')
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
  it('not a page that has shown no group since it loaded, until it has been there for 90 s', async () => {
    const { back, bob, carol } = await aliceElsewhere()
    at(60_000)
    expect(kinds(await carol.apart())).toEqual([])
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
    expect(kinds(await carol.apart())).toEqual([])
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
    expect(kinds(await carol.apart())).toEqual([])
    at(20_000 + 90_000)
    expect(kinds(await carol.apart())).toEqual(['mls_key_package'])
    await closeAll(...pages, bob, carol)
  }, 60_000)
})

describe('members of one group move together', () => {
  it('whoever cannot open the lowest id either asks as soon as another of its group does', async () => {
    const { alice, bob, carol } = await threeInOne()
    const question = only(await carol.apart(), 'mls_key_package')
    expect(kinds(await bob.receive(carolId, question))).toEqual([])
    // His call finds out up to a second later that Alice's frames do not open.
    expect(bob.hearsNot(false)).toBe(false)
    expect(bob.hearsNot(true)).toBe(true)
    expect(kinds(await bob.apart(true))).toEqual(['mls_key_package'])
    at(3001)
    expect(bob.hearsNot(true)).toBe(false)
    // Not more often than once per 30 s, however often it is told.
    at(29_000)
    expect(kinds(await bob.receive(carolId, question))).toEqual([])
    at(30_000)
    expect(kinds(await bob.receive(carolId, question))).toEqual(['mls_key_package'])
    await closeAll(alice, bob, carol)
  }, 60_000)

  it('and so does whoever still has the leaf the lowest id left behind', async () => {
    const { back, alice, bob, carol, asked } = await carolAsked()
    // Bob acts no more than before; he saw the same package, and a welcome of that page.
    const canCommit = vi.spyOn(bob as unknown as { canCommit(): boolean }, 'canCommit').mockReturnValue(false)
    await bob.receive(aliceId, alice.hello)
    await bob.receive(aliceId, await sideDoor(back, inside(await open(daveId)).hello()))
    expect(kinds(await bob.receive(carolId, asked))).toEqual(['mls_key_package'])
    canCommit.mockRestore()
    await closeAll(back, bob, carol)
  }, 60_000)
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

  it('not one that comes later than 10 s', async () => {
    const { back, bob, carol, asked } = await carolAsked()
    const answer = only(await back.receive(carolId, asked), 'mls_welcome')
    at(10_001)
    expect((await carol.receive(aliceId, answer)).verification?.members).toEqual(trio)
    await closeAll(back, bob, carol)
  }, 60_000)

  it('not one of an id that is not the lowest any more', async () => {
    vi.useFakeTimers({ toFake: FAKED, now: START })
    // Bob leads; Carol asks him, and then Alice, who is lower, comes into the Talk.
    const [bob, carol] = [await open(bobId), await open(carolId)]
    await bob.sync([bobId])
    await bob.sync([bobId, carolId])
    const joined = await bob.receive(carolId, only(await carol.sync([bobId, carolId]), 'mls_key_package'))
    await carol.receive(bobId, only(joined, 'mls_welcome'))
    const asked = only(await carol.apart(), 'mls_key_package')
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
